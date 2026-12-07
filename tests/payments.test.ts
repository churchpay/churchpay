import assert from "node:assert/strict";
import { test } from "node:test";
import { PaymentService } from "../lib/payment-service";
import { formatPayPalAmount } from "../lib/money";
import type { Payment, PaymentStore } from "../lib/payment-store";
import type { PayPalCapture, PayPalGateway, PayPalOrder } from "../lib/paypal";

const reference = { domain: "demo", groupId: "10", personId: "20" };
function fixture() {
  let payment: Payment | null = null;
  let locked = false;
  const saved: Payment[] = [];
  const history: { payment: Payment; reason: string }[] = [];
  const store: PaymentStore = {
    async withLock(_reference, work) {
      if (locked) throw new Error("locked");
      locked = true;
      try {
        return await work({
          get: async () => structuredClone(payment),
          save: async (value) => {
            payment = structuredClone(value);
            saved.push(structuredClone(value));
          },
          archive: async (value, reason) => {
            assert.equal(value.id, payment?.id);
            history.push({ payment: structuredClone(value), reason });
            payment = null;
          },
        });
      } finally {
        locked = false;
      }
    },
  };
  const state = {
    amountCents: 6900,
    paid: false,
    syncFails: false,
    timeoutAfterCapture: false,
    createThrows: false,
    readError: null as Error | null,
    captureReturnsNothing: false,
    beforeQuote: null as (() => void) | null,
    captureStatus: "COMPLETED",
    creates: 0,
    captures: 0,
    syncs: [] as boolean[],
    order: null as PayPalOrder | null,
    capture: null as PayPalCapture | null,
    now: Date.now(),
  };
  const paypal: PayPalGateway = {
    async create(value, quote) {
      assert.equal(quote.groupName, "Real group");
      assert.equal(quote.personName, "Test Participant");
      state.creates++;
      state.order = {
        id: `ORDER${state.creates}`,
        status: "APPROVED",
        intent: "CAPTURE",
        purchaseUnits: [
          {
            customId: value.id,
            invoiceId: `churchpay-${value.id}`,
            amount: {
              currencyCode: "EUR",
              value: formatPayPalAmount(value.amountCents),
            },
            payee: { merchantId: "MERCHANT" },
          },
        ],
      };
      if (state.createThrows) throw new Error("lost create response");
      return state.order.id;
    },
    async read() {
      if (state.readError) throw state.readError;
      return structuredClone(state.order);
    },
    async capture(_orderId, requestId) {
      assert.equal(saved.at(-1)?.captureRequested, true);
      assert(requestId.endsWith("-capture"));
      state.captures++;
      if (state.captureReturnsNothing) return;
      state.order!.status = "COMPLETED";
      state.order!.purchaseUnits[0].payments = {
        captures: [{ id: "CAPTURE1" }],
      };
      state.capture = {
        id: "CAPTURE1",
        status: state.captureStatus,
        amount: structuredClone(state.order!.purchaseUnits[0].amount),
        finalCapture: true,
      };
      if (state.timeoutAfterCapture)
        throw new Error("response lost after capture");
    },
    async readCapture() {
      return structuredClone(state.capture!);
    },
  };
  const service = new PaymentService({
    store,
    paypal,
    quote: async () => {
      state.beforeQuote?.();
      return {
        groupName: "Real group",
        personName: "Test Participant",
        amountCents: state.amountCents,
        paidFieldId: 5,
        paid: state.paid,
      };
    },
    setPaid: async (_ref, id, paid) => {
      assert.equal(id, 5);
      assert(
        ["completed", "refunded", "reversed", "review"].includes(
          saved.at(-1)!.status,
        ),
      );
      if (state.syncFails) throw new Error("ChurchTools unavailable");
      state.syncs.push(paid);
      state.paid = paid;
    },
    merchantId: "MERCHANT",
    clientId: "PUBLIC_CLIENT",
    now: () => state.now,
  });
  return {
    service,
    state,
    saved,
    history,
    payment: () => payment,
    seed: (value: Payment) => {
      payment = structuredClone(value);
    },
  };
}

test("one registration reuses its order and repeated captures do not charge twice", async () => {
  const f = fixture();
  const info = await f.service.info(reference);
  assert.equal(info.type, "data");
  assert.equal("personName" in info, false);
  assert.deepEqual(
    await f.service.create(reference),
    await f.service.create(reference),
  );
  assert.equal(f.state.creates, 1);
  assert.deepEqual(await f.service.capture(reference, "ORDER1"), {
    type: "status",
    status: "completed",
    synced: true,
  });
  await f.service.capture(reference, "ORDER1");
  assert.equal(f.state.captures, 1);
  assert.deepEqual(f.state.syncs, [true]);
});

test("reject an order belonging to another registration before calling PayPal", async () => {
  const f = fixture();
  await f.service.create(reference);
  await assert.rejects(f.service.capture(reference, "OTHERORDER"));
  assert.equal(f.state.captures, 0);
});

for (const mutation of [
  "custom",
  "invoice",
  "merchant",
  "amount",
  "currency",
  "order",
  "intent",
  "units",
] as const) {
  test(`reject mismatched PayPal ${mutation} before charging`, async () => {
    const f = fixture();
    await f.service.create(reference);
    const order = f.state.order!;
    const unit = order.purchaseUnits[0];
    if (mutation === "custom") unit.customId = "another-registration";
    if (mutation === "invoice") unit.invoiceId = "another-invoice";
    if (mutation === "merchant") unit.payee.merchantId = "OTHER";
    if (mutation === "amount") unit.amount.value = "0.01";
    if (mutation === "currency") unit.amount.currencyCode = "USD";
    if (mutation === "order") order.id = "OTHERORDER";
    if (mutation === "intent")
      (order as { intent: string }).intent = "AUTHORIZE";
    if (mutation === "units") order.purchaseUnits.push(structuredClone(unit));
    assert.equal(
      (await f.service.capture(reference, "ORDER1")).status,
      "review",
    );
    assert.equal(f.state.captures, 0);
    assert.deepEqual(f.state.syncs, []);
  });
}

test("pending capture is not paid; later completion is reconciled", async () => {
  const f = fixture();
  f.state.captureStatus = "PENDING";
  await f.service.create(reference);
  assert.deepEqual(await f.service.capture(reference, "ORDER1"), {
    type: "status",
    status: "pending",
    synced: false,
  });
  assert.deepEqual(f.state.syncs, []);
  f.state.capture!.status = "COMPLETED";
  await f.service.reconcile(reference);
  assert.deepEqual(f.state.syncs, [true]);
  assert.equal(f.state.captures, 1);
});

test("the payment timestamp comes from PayPal and refunds do not restart the 30-day window", async () => {
  const f = fixture();
  await f.service.create(reference);
  assert.equal(f.payment()!.paidAt, null);
  f.state.order!.status = "COMPLETED";
  f.state.order!.purchaseUnits[0].payments = { captures: [{ id: "CAPTURE1" }] };
  const paidAt = f.state.now - 2 * 86400000;
  f.state.capture = {
    id: "CAPTURE1",
    status: "COMPLETED",
    amount: { currencyCode: "EUR", value: "69.00" },
    finalCapture: true,
    createTime: new Date(paidAt).toISOString(),
  };
  await f.service.reconcile(reference);
  assert.equal(f.payment()!.paidAt, paidAt);
  f.state.now += 3 * 86400000;
  f.state.capture.status = "REFUNDED";
  await f.service.reconcile(reference);
  assert.equal(f.payment()!.paidAt, paidAt);
});

test("successful capture survives ChurchTools failure and retries only synchronization", async () => {
  const f = fixture();
  f.state.syncFails = true;
  await f.service.create(reference);
  assert.deepEqual(await f.service.capture(reference, "ORDER1"), {
    type: "status",
    status: "completed",
    synced: false,
  });
  assert.equal(f.payment()!.status, "completed");
  f.state.syncFails = false;
  await f.service.capture(reference, "ORDER1");
  assert.equal(f.state.captures, 1);
  assert.deepEqual(f.state.syncs, [true]);
});

test("lost capture response is recovered from authoritative PayPal state", async () => {
  const f = fixture();
  f.state.timeoutAfterCapture = true;
  await f.service.create(reference);
  await assert.rejects(f.service.capture(reference, "ORDER1"));
  assert.equal(f.payment()!.captureRequested, true);
  await f.service.reconcile(reference);
  assert.equal(f.state.captures, 1);
  assert.deepEqual(f.state.syncs, [true]);
});

test("approval alone does not authorize a background capture", async () => {
  const f = fixture();
  await f.service.create(reference);
  await f.service.reconcile(reference);
  assert.equal(f.state.captures, 0);
});

for (const status of ["CREATED", "APPROVED", "VOIDED", "MISSING"]) {
  test(`an expired uncaptured ${status} checkout is archived and can be paid again`, async () => {
    const f = fixture();
    await f.service.create(reference);
    const oldId = f.payment()!.id;
    f.state.now += 7 * 60 * 60 * 1000;
    if (status === "MISSING") f.state.order = null;
    else f.state.order!.status = status;
    assert.equal(await f.service.reconcile(reference), null);
    assert.equal(f.payment(), null);
    assert.equal(f.history[0].payment.id, oldId);
    assert.equal(f.history[0].payment.captureRequested, false);
    assert.deepEqual(await f.service.create(reference), {
      type: "order",
      orderId: "ORDER2",
    });
    assert.notEqual(f.payment()!.id, oldId);
    await assert.rejects(f.service.capture(reference, "ORDER1"));
    assert.equal(f.state.captures, 0);
    assert.equal(
      (await f.service.capture(reference, "ORDER2")).status,
      "completed",
    );
    assert.equal(f.state.captures, 1);
  });
}

test("cancelling a checkout retires only its own uncharged order", async () => {
  const f = fixture();
  await f.service.create(reference);
  assert.equal(await f.service.cancel(reference, "ORDER1"), null);
  assert.equal(f.history[0].reason, "checkout_cancelled");
  await f.service.create(reference);
  assert.equal(await f.service.cancel(reference, "ORDER1"), null);
  assert.equal(f.payment()!.orderId, "ORDER2");
  await f.service.capture(reference, "ORDER2");
  assert.equal(
    (await f.service.cancel(reference, "ORDER2"))!.status,
    "completed",
  );
  assert.equal(f.history.length, 1);
});

test("price changes replace a never-captured order directly on the next create request", async () => {
  const f = fixture();
  await f.service.create(reference);
  f.state.amountCents = 9000;
  assert.deepEqual(await f.service.create(reference), {
    type: "order",
    orderId: "ORDER2",
  });
  assert.equal(f.history[0].payment.amountCents, 6900);
  assert.equal(f.payment()!.amountCents, 9000);
  assert.equal(
    (await f.service.capture(reference, "ORDER2")).status,
    "completed",
  );
});

test("provider timeouts and authentication failures never look like missing orders", async () => {
  for (const message of ["timeout", "401", "403", "500"]) {
    const f = fixture();
    await f.service.create(reference);
    f.state.readError = new Error(message);
    await assert.rejects(f.service.create(reference));
    assert.equal(f.history.length, 0);
    assert.equal(f.state.creates, 1);
  }
});

test("a capture-requested missing or expired order stays blocked for real review", async () => {
  for (const status of ["MISSING", "CREATED", "APPROVED", "VOIDED", "SAVED"]) {
    const f = fixture();
    await f.service.create(reference);
    f.state.captureReturnsNothing = true;
    await f.service.capture(reference, "ORDER1");
    f.state.now += 7 * 60 * 60 * 1000;
    if (status === "MISSING") f.state.order = null;
    else f.state.order!.status = status;
    assert.equal((await f.service.reconcile(reference))!.status, "review");
    assert.equal((await f.service.create(reference)).type, "status");
    assert.equal(f.history.length, 0);
    assert.equal(f.state.creates, 1);
    assert.equal(f.state.captures, 1);
  }
});

test("a price change during the final capture check retires an uncharged order", async () => {
  const f = fixture();
  await f.service.create(reference);
  let checks = 0;
  f.state.beforeQuote = () => {
    if (++checks === 2) f.state.amountCents = 9000;
  };
  await assert.rejects(
    f.service.capture(reference, "ORDER1"),
    /expired or changed/,
  );
  assert.equal(f.state.captures, 0);
  assert.equal(f.payment(), null);
  assert.equal((await f.service.create(reference)).type, "order");
  assert.equal(f.payment()!.amountCents, 9000);
});

test("an observed capture is never discarded even if captureRequested was false", async () => {
  const f = fixture();
  await f.service.create(reference);
  f.state.order!.status = "COMPLETED";
  f.state.order!.purchaseUnits[0].payments = { captures: [{ id: "CAPTURE1" }] };
  f.state.capture = {
    id: "CAPTURE1",
    status: "COMPLETED",
    amount: { currencyCode: "EUR", value: "69.00" },
    finalCapture: true,
  };
  f.state.amountCents = 9000;
  assert.equal((await f.service.create(reference)).type, "status");
  assert.equal(f.history.length, 0);
  assert.equal(f.state.creates, 1);
});

test("operator rechecks are passive and can recover a previously unclear settlement", async () => {
  const f = fixture();
  await f.service.create(reference);
  f.state.captureReturnsNothing = true;
  await f.service.capture(reference, "ORDER1");
  f.state.now += 7 * 60 * 60 * 1000;
  await f.service.reconcile(reference);
  const id = f.payment()!.id;
  assert.equal(
    (await f.service.recheckReview(reference, id))!.status,
    "review",
  );
  assert.equal(f.state.captures, 1);
  f.state.order!.status = "COMPLETED";
  f.state.order!.purchaseUnits[0].payments = { captures: [{ id: "CAPTURE1" }] };
  f.state.capture = {
    id: "CAPTURE1",
    status: "COMPLETED",
    amount: { currencyCode: "EUR", value: "69.00" },
    finalCapture: true,
  };
  assert.equal(
    (await f.service.recheckReview(reference, id))!.status,
    "completed",
  );
  assert.deepEqual(f.state.syncs, [true]);
  assert.equal(f.state.captures, 1);
});

test("release refuses an unknown requested capture and stale operator UUIDs", async () => {
  const f = fixture();
  await f.service.create(reference);
  f.state.captureReturnsNothing = true;
  await f.service.capture(reference, "ORDER1");
  f.state.order = null;
  await f.service.reconcile(reference);
  const id = f.payment()!.id;
  await assert.rejects(
    f.service.releaseReview(reference, id, "Checked by accounting"),
    /unknown capture/,
  );
  assert.equal(f.history.length, 0);
  await assert.rejects(
    f.service.releaseReview(reference, "another-uuid", "Checked by accounting"),
  );
  await assert.rejects(f.service.releaseReview(reference, id, ""));
});

test("operator release permits a missing uncharged order or a definitively voided capture attempt", async () => {
  for (const requested of [false, true]) {
    const f = fixture();
    await f.service.create(reference);
    const payment = {
      ...f.payment()!,
      status: "review" as const,
      captureRequested: requested,
      reviewReason: "manual_check",
    };
    f.seed(payment);
    if (requested) f.state.order!.status = "VOIDED";
    else f.state.order = null;
    assert.deepEqual(
      await f.service.releaseReview(
        reference,
        payment.id,
        "Verified no settlement",
      ),
      {
        released: true,
        paymentId: payment.id,
      },
    );
    assert.equal(f.payment(), null);
    assert.equal(f.history.length, 1);
    assert.equal(f.state.captures, 0);
  }
});

for (const status of ["PENDING", "COMPLETED", "PARTIALLY_REFUNDED"]) {
  test(`operator release cannot reset a ${status} capture`, async () => {
    const f = fixture();
    await f.service.create(reference);
    await f.service.capture(reference, "ORDER1");
    f.state.capture!.status = "PARTIALLY_REFUNDED";
    await f.service.reconcile(reference);
    f.state.capture!.status = status;
    await assert.rejects(
      f.service.releaseReview(
        reference,
        f.payment()!.id,
        "Checked by accounting",
      ),
      /release refused/,
    );
    assert.equal(f.history.length, 0);
    assert.equal(f.state.creates, 1);
  });
}

test("operator release archives fully refunded reviews with a reason and permits a new attempt", async () => {
  const f = fixture();
  await f.service.create(reference);
  await f.service.capture(reference, "ORDER1");
  f.state.capture!.status = "PARTIALLY_REFUNDED";
  await f.service.reconcile(reference);
  const oldId = f.payment()!.id;
  f.state.capture!.status = "REFUNDED";
  assert.deepEqual(
    await f.service.releaseReview(
      reference,
      oldId,
      "Remaining balance refunded",
    ),
    { released: true, paymentId: oldId },
  );
  assert.equal(
    f.history[0].reason,
    "operator_release: Remaining balance refunded",
  );
  assert.equal(f.history[0].payment.captureId, "CAPTURE1");
  assert.equal(f.payment(), null);
  assert.deepEqual(f.state.syncs, [true, false]);
  assert.equal((await f.service.create(reference)).type, "order");
  await assert.rejects(f.service.capture(reference, "ORDER1"));
});

test("a cancelled event cannot archive a pending capture", async () => {
  const f = fixture();
  f.state.captureStatus = "PENDING";
  await f.service.create(reference);
  await f.service.capture(reference, "ORDER1");
  assert.equal(
    (await f.service.cancel(reference, "ORDER1"))!.status,
    "pending",
  );
  assert.equal(f.history.length, 0);
});

test("changed prices and already paid registrations retire an uncaptured order without charging", async () => {
  for (const change of ["amount", "paid"]) {
    const f = fixture();
    await f.service.create(reference);
    if (change === "amount") f.state.amountCents = 7000;
    else f.state.paid = true;
    await assert.rejects(f.service.capture(reference, "ORDER1"));
    assert.equal(f.payment(), null);
    assert.equal(f.history.length, 1);
    assert.equal(f.state.captures, 0);
  }
});

test("full refunds and reversals update ChurchTools without enabling another charge", async () => {
  for (const status of ["REFUNDED", "REVERSED"]) {
    const f = fixture();
    await f.service.create(reference);
    await f.service.capture(reference, "ORDER1");
    f.state.capture!.status = status;
    await f.service.reconcile(reference);
    assert.deepEqual(f.state.syncs, [true, false]);
    assert.equal((await f.service.create(reference)).type, "status");
    assert.equal(f.state.creates, 1);
    assert.equal(f.state.captures, 1);
  }
});

test("partial refunds require review instead of guessing a boolean payment state", async () => {
  const f = fixture();
  await f.service.create(reference);
  await f.service.capture(reference, "ORDER1");
  f.state.capture!.status = "PARTIALLY_REFUNDED";
  assert.equal((await f.service.reconcile(reference))!.status, "review");
  assert.deepEqual(f.state.syncs, [true]);
});

test("a verified reversal stays reversed when the capture-details API is stale", async () => {
  const f = fixture();
  await f.service.create(reference);
  await f.service.capture(reference, "ORDER1");
  await assert.rejects(f.service.recordReversal(reference, "OTHER_CAPTURE"));
  assert.deepEqual(f.state.syncs, [true]);
  await f.service.recordReversal(reference, "CAPTURE1");
  assert.deepEqual(f.state.syncs, [true, false]);
  assert.equal((await f.service.reconcile(reference))!.status, "reversed");
  assert.deepEqual(f.state.syncs, [true, false]);
});

test("expired ambiguous create requests are archived without reusing an old idempotency key", async () => {
  const f = fixture();
  f.state.createThrows = true;
  await assert.rejects(f.service.create(reference));
  assert.equal(f.payment()!.orderId, null);
  f.state.now += 6 * 60 * 60 * 1000;
  const oldId = f.payment()!.id;
  assert.equal(await f.service.reconcile(reference), null);
  f.state.createThrows = false;
  assert.equal((await f.service.create(reference)).type, "order");
  assert.notEqual(f.payment()!.id, oldId);
  assert.equal(f.state.creates, 2);
});

test("existing uncaptured orders are replaced when their quoted amount changes", async () => {
  const f = fixture();
  await f.service.create(reference);
  f.state.amountCents = 7000;
  const info = await f.service.info(reference);
  assert.equal(info.type, "data");
  assert.equal((await f.service.create(reference)).type, "order");
  assert.equal(f.state.creates, 2);
});

for (const mutation of ["amount", "currency", "partial", "id"] as const) {
  test(`invalid capture ${mutation} never marks a registration paid`, async () => {
    const f = fixture();
    await f.service.create(reference);
    f.state.order!.status = "COMPLETED";
    f.state.order!.purchaseUnits[0].payments = {
      captures: [{ id: "CAPTURE1" }],
    };
    f.state.capture = {
      id: "CAPTURE1",
      status: "COMPLETED",
      amount: { currencyCode: "EUR", value: "69.00" },
      finalCapture: true,
    };
    if (mutation === "amount") f.state.capture.amount.value = "0.01";
    if (mutation === "currency") f.state.capture.amount.currencyCode = "USD";
    if (mutation === "partial") f.state.capture.finalCapture = false;
    if (mutation === "id") f.state.capture.id = "OTHER_CAPTURE";
    assert.equal(
      (await f.service.capture(reference, "ORDER1")).status,
      "review",
    );
    assert.deepEqual(f.state.syncs, []);
  });
}
