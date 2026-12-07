import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, OrdersController } from "@paypal/paypal-server-sdk";
import { paypalGateway } from "../lib/paypal";

test("only a typed PayPal 404 permits retiring a missing order", async (t) => {
  let failure: unknown;
  t.mock.method(OrdersController.prototype, "getOrder", async () => {
    throw failure;
  });
  const gateway = paypalGateway({
    domain: "demo",
    churchToolsUrl: "https://demo.church.tools",
    churchToolsToken: "dummy",
    clientId: "dummy",
    clientSecret: "dummy",
    merchantId: "MERCHANT",
    environment: "sandbox",
    webhookId: "WEBHOOK",
  });
  for (const statusCode of [401, 403, 404, 429, 500]) {
    failure = new ApiError(
      {
        request: {
          method: "GET",
          url: "https://api-m.sandbox.paypal.com/v2/checkout/orders/ORDER1",
        },
        response: { statusCode, headers: {}, body: "{}" },
      },
      "Provider error",
    );
    if (statusCode === 404) assert.equal(await gateway.read("ORDER1"), null);
    else
      await assert.rejects(
        gateway.read("ORDER1"),
        (error) => error === failure,
      );
  }
  for (failure of [new Error("timeout"), { statusCode: 404 }])
    await assert.rejects(gateway.read("ORDER1"), (error) => error === failure);
});
