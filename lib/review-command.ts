import { z } from "zod";
import { domainSchema } from "./config";

export function parseReviewCommand(args: string[]) {
  if (args[0] === "list" && args.length <= 2)
    return {
      command: "list" as const,
      domain: args[1] === undefined ? undefined : domainSchema.parse(args[1]),
    };
  if (args[0] === "recheck" && args.length === 2)
    return { command: "recheck" as const, id: z.uuid().parse(args[1]) };
  if (args[0] === "release" && args.length === 4 && args[2] === "--reason")
    return {
      command: "release" as const,
      id: z.uuid().parse(args[1]),
      reason: z.string().trim().min(3).max(500).parse(args[3]),
    };
  throw new Error(
    "Usage: npm run review -- list [domain] | recheck <payment-uuid> | release <payment-uuid> --reason <reason>",
  );
}
