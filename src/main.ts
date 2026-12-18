// Keep the existing CLI working without loading Jeb when a Pubchi role is requested.
const index = process.argv.indexOf("--role", 2);
const role = index < 0 ? undefined : process.argv[index + 1];
if (role === "pubchi") await import("@pubky/pubchi/runtime");
else if (role === "pubchi-migrate") await import("@pubky/pubchi/migrate");
else await import("@pubky/jeb/runtime");
