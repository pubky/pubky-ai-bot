// An old Compose command may repeat the image's role. Never switch roles inside an image.
export function assertPubchiArgs(role: "pubchi" | "pubchi-migrate", args = process.argv.slice(2)): void {
  if (args.length === 0 || (args.length === 2 && args[0] === "--role" && args[1] === role)) return;
  throw new Error(`Unexpected arguments for ${role}`);
}
