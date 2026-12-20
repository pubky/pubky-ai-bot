import type { SwitchName } from "@pubky/bot-kit/policy/switches";
export * from "@pubky/bot-kit/policy/switches";

export function envSwitchOn(name: SwitchName | "global"): boolean {
  if (process.env.JEB_DISABLED === "1") return true;
  if (process.env.JEB_SWITCH_GLOBAL === "1") return true;
  const key = `JEB_SWITCH_${name.toUpperCase()}`;
  return process.env[key] === "1";
}
