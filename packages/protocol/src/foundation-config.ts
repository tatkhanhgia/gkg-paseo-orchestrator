import { z } from "zod";

/**
 * Foundation values shared by the wire schemas and the daemon's config file. They live outside
 * `messages` so reading config.json never loads the whole wire schema.
 */
export const FoundationCredentialRefSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);
export const BeadsCentralEndpointSchema = z.url().superRefine((value, context) => {
  const endpoint = new URL(value);
  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
    context.addIssue({
      code: "custom",
      message: "Beads Central endpoint must use http or https",
    });
  }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    context.addIssue({
      code: "custom",
      message: "Beads Central endpoint must not contain credentials, query, or fragment",
    });
  }
});

export const PeerDelegationRunModeSchema = z.enum(["guarded", "unattended"]);
export type PeerDelegationRunMode = z.infer<typeof PeerDelegationRunModeSchema>;
