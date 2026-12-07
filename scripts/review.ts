import "dotenv/config";
import {
  database,
  findPaymentById,
  listReviewPayments,
} from "../lib/payment-store";
import { paymentService } from "../lib/payments";
import { parseReviewCommand } from "../lib/review-command";

async function main() {
  const command = parseReviewCommand(process.argv.slice(2));
  if (command.command === "list") {
    console.log(
      JSON.stringify(await listReviewPayments(command.domain), null, 2),
    );
    return;
  }
  const payment = await findPaymentById(command.id);
  if (!payment)
    throw new Error(
      "No active payment found for this UUID; it may have been archived already",
    );
  const service = paymentService(payment.domain);
  const result =
    command.command === "recheck"
      ? await service.recheckReview(payment, payment.id)
      : await service.releaseReview(payment, payment.id, command.reason);
  console.log(
    JSON.stringify(
      result ?? { archived: true, paymentId: payment.id },
      null,
      2,
    ),
  );
}
main()
  .catch((error: unknown) => {
    // CLI validation and service errors contain no provider credentials. Provider
    // exceptions can contain complete request bodies, so never print those.
    console.error(
      error instanceof Error && error.constructor === Error
        ? error.message
        : "Review command failed. Check arguments, configuration and provider availability.",
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    if (process.env.DATABASE_URL) await database().end();
  });
