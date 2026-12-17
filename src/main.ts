// Keep the existing CLI working without loading Jeb when a Pubchi role is requested.
const index = process.argv.indexOf("--role", 2);
const role = index < 0 ? undefined : process.argv[index + 1];
if (role === "pubchi") await import("./pubchi-main.js");
else if (role === "pubchi-migrate") await import("./pubchi-migrate.js");
else await import("./jeb-main.js");
